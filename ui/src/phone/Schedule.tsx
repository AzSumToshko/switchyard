// One schedule: when it runs and how its last run went, what can be done with it, and the page
// that changes it. What a schedule is made of is the same for a new one and an old one (SchedFields).
import { useEffect, useState } from "react";
import { cap } from "../lib/format";
import { api, message, type Made } from "./api";
import { Clip, Fact, Sheet, ToggleRow } from "./parts";
import { Chip, ProjectSelect } from "./sheets";
import { act, ask, openTask, setOpen, toast, type SchedDraft, type Ui } from "./state";
import { ago, span } from "./words";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const RHYTHMS: [string, string][] = [["day", "Every day"], ["weekdays", "Monday to Friday"], ["week", "Once a week"], ["hours", "Every few hours"]];

/** GET /api/schedules/:id. `mine`: its folder is one the phone may use. `trigger`: the event that starts it, in words. */
interface FullSchedule extends SchedDraft { id: string; project: string; trigger?: string; mine: boolean }

/** Why it cannot be saved yet, or nothing. */
export function schedProblem(d: SchedDraft): string {
  if (!d.prompt.trim()) return "Write what should be done.";
  if (d.every === "hours" && !(Number.isInteger(d.hours) && d.hours >= 1 && d.hours <= 168)) return "Between 1 and 168 whole hours.";
  return d.every !== "hours" && !d.time ? "Choose a time of day." : "";
}

export function SchedFields({ s, d, set, trigger, folder }: { s: Ui; d: SchedDraft; set: (change: Partial<SchedDraft>) => void; trigger?: string; folder?: { name: string; path: string } }) {
  const agents: [string, string][] = [["auto", "Automatic"], ...s.state!.agents.filter((a) => a.available || a.id === d.agent).map((a): [string, string] => [a.id, a.label])];
  const kinds = ["", ...new Set([...s.state!.kinds, ...(d.kind ? [d.kind] : [])])];
  return (
    <>
      <label style={{ marginTop: "4px" }}>Task</label>
      <textarea placeholder="What should be done each time? The agent starts with no other context." value={d.prompt} aria-label="Task" onChange={(event) => set({ prompt: event.target.value })} />
      <label>Name (optional)</label><input type="text" value={d.name} maxLength={80} placeholder="The first line of the task is used" aria-label="Name" onChange={(event) => set({ name: event.target.value })} />
      <label>Project</label><ProjectSelect s={s} cwd={d.cwd} choose={(cwd) => set({ cwd })} other={folder} />
      <label>Agent</label><div className="chips">{agents.map(([id, label]) => <Chip key={id} label={label} on={d.agent === id} click={() => set({ agent: id })} mark={id} />)}</div>
      {trigger ? <><label>When</label><div className="card"><div className="t">{trigger}</div><div className="m">An event starts it. That is changed at the computer.</div></div></>
        : <><label>How often</label><div className="chips">{RHYTHMS.map(([id, label]) => <Chip key={id} label={label} on={d.every === id} click={() => set({ every: id })} />)}</div>
          {d.every === "week" ? <><label>Day</label><select aria-label="Day" value={d.weekday} onChange={(event) => set({ weekday: Number(event.target.value) })}>{WEEKDAYS.map((day, index) => <option key={index} value={index}>{day}</option>)}</select></> : null}
          {d.every === "hours" ? <><label>Every how many hours</label><input type="number" inputMode="numeric" min={1} max={168} value={Number.isNaN(d.hours) || d.hours === 0 ? "" : d.hours} aria-label="Hours" onChange={(event) => set({ hours: Number(event.target.value) })} /></>
            : <><label>Time</label><input type="time" value={d.time} aria-label="Time" onChange={(event) => set({ time: event.target.value })} /></>}</>}
      <label>Kind of work (picks the agent when it is automatic)</label><div className="chips">{kinds.map((kind) => <Chip key={kind} label={kind ? cap(kind) : "Not set"} on={(d.kind ?? "") === kind} click={() => set({ kind })} />)}</div>
      <div className="card" style={{ marginTop: "16px" }}><ToggleRow title="Work in a copy" text="Its changes wait for you to apply them. The project is not touched meanwhile." on={d.isolate === true} flip={() => set({ isolate: !d.isolate })} /></div>
    </>
  );
}

/** Reads a schedule in full; the state the phone keeps has only its name and when it runs. */
function useSchedule(id: string) {
  const [full, setFull] = useState<FullSchedule | null>(null);
  const [error, setError] = useState("");
  const read = () => { setError(""); api<FullSchedule>("GET", "/schedules/" + id).then(setFull, (err) => setError(message(err))); };
  useEffect(read, [id]);
  return { full, setFull, error, read };
}
const Waiting = ({ error, read }: { error: string; read: () => void }) => <div className="empty">{error ? <><div>{error}</div><div className="btns"><button className="b" onClick={read}>Try again</button></div></> : "Loading…"}</div>;

export function ScheduleSheet({ s, id }: { s: Ui; id: string }) {
  const sched = s.state!.schedules.find((one) => one.id === id);
  const { full, error, read } = useSchedule(id);
  if (!sched) return <Sheet title="Schedule"><div className="empty">This schedule no longer exists.</div></Sheet>;
  const agent = full && (full.agent === "auto" ? "Automatic" : s.state!.agents.find((a) => a.id === full.agent)?.label ?? cap(full.agent));
  const run = async () => { const made = await act<Made>("POST", `/schedules/${id}/run`, {}, "Started"); if (made?.id) void openTask(made.id); };
  const remove = () => ask(`Delete the schedule "${sched.name}"? Tasks it already started are kept.`, "Delete schedule", async () => { if ((await act("POST", `/schedules/${id}/delete`, {}, "Schedule deleted")) !== undefined) setOpen(null); });
  const lastTask = sched.lastTaskId;
  return (
    <Sheet title={sched.name} actions={<><button className="b" onClick={() => void act("POST", `/schedules/${id}/${sched.enabled ? "pause" : "resume"}`, {}, sched.enabled ? "Paused" : "Resumed")}>{sched.enabled ? "Pause" : "Resume"}</button><button className="b go" onClick={() => void run()}>Run now</button></>}>
      <div className="card"><div className="t">{sched.when}</div><div className="m">{!sched.enabled ? "Paused. It does not run until you resume it." : sched.event ? "Waiting for it to happen" : sched.nextRunAt ? "Next run in " + span(sched.nextRunAt - Date.now()) : ""}</div></div>
      {sched.lastNote ? <div className="card attn"><div className="m">{sched.lastNote}</div></div> : null}
      {lastTask ? <div className="btns" style={{ margin: "0 0 8px" }}><button className="b" onClick={() => void openTask(lastTask)}>{"Open the last run" + (sched.lastRunAt ? ", " + ago(sched.lastRunAt) : "")}</button></div> : null}
      {full ? <>
        <h2>Task</h2><div className="card"><Clip s={s} name={"sched" + id} text={full.prompt} /></div>
        <div className="card"><Fact label="Project" value={full.project} /><Fact label="Agent" value={agent} /><Fact label="Kind" value={full.kind ? cap(full.kind) : ""} /><Fact label="Works in" value={full.isolate ? "A copy, applied by you" : "The project itself"} />{lastTask || !sched.lastRunAt ? null : <Fact label="Last run" value={ago(sched.lastRunAt)} />}</div>
        {full.mine ? null : <div className="m" style={{ margin: "8px 4px" }}>It works in a folder the phone may not use. To change it here, move it to one of your projects.</div>}
      </> : <Waiting error={error} read={read} />}
      <div className="btns"><button className="b no" onClick={remove}>Delete</button><button className="b" disabled={!full} onClick={() => setOpen({ kind: "schededit", id })}>Change it</button></div>
    </Sheet>
  );
}

export function ScheduleEditSheet({ s, id }: { s: Ui; id: string }) {
  const { full, setFull, error, read } = useSchedule(id);
  const [folder, setFolder] = useState<{ name: string; path: string }>();
  // The folder it works in now stays on offer when it is one opened to the phone and not a project.
  useEffect(() => { if (full?.mine && !folder) setFolder({ name: full.project, path: full.cwd }); }, [full]);
  const back = () => setOpen({ kind: "schedule", id });
  // A folder the phone may not use is not among the projects, and one of those has to be chosen.
  const d = full && (full.mine || s.state!.projects.some((p) => p.path === full.cwd) ? full : { ...full, cwd: "" });
  const save = async () => {
    if (!d) return;
    const problem = full?.trigger ? (d.prompt.trim() ? "" : "Write what should be done.") : schedProblem(d);
    if (problem) return toast(problem);
    const { name, prompt, cwd, agent, kind, isolate, every, time, weekday, hours } = d;
    if ((await act("POST", "/schedules/" + id, { name, prompt, cwd, agent, kind, isolate, every, time, weekday, hours }, "Schedule saved")) !== undefined) back();
  };
  return (
    <Sheet title="Change the schedule" back={back} actions={d ? <button className="b go" onClick={() => void save()}>Save</button> : null}>
      {d ? <SchedFields s={s} d={d} set={(change) => setFull((now) => now && { ...now, ...change, ...(change.cwd ? { mine: true } : {}) })} trigger={full?.trigger} folder={folder} /> : <Waiting error={error} read={read} />}
    </Sheet>
  );
}

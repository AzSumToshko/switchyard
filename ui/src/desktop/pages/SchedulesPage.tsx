// The Schedules page: tasks that start by themselves on a rhythm, and the dialog that makes or
// changes one.
import { useEffect, useRef, useState } from "react";
import { IconButton, ListState, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, baseName, cap, formatAgo, formatClock, formatSpan } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import { saved } from "../../lib/storage";
import { createStore, useNow, useStore } from "../../lib/store";
import type { Schedule } from "../../../../src/schedules";
import { navigate } from "../navigate";
import { app, useApp } from "../state";

/** A schedule being written: a new one has no id and no next run until the daemon has saved it. */
type ScheduleDraft = Omit<Schedule, "id" | "nextRunAt"> & Partial<Pick<Schedule, "id" | "nextRunAt">>;

// What the page last drew, kept between visits: it stays on screen until the list has been read again.
// `drawn` counts the readings, so every row starts afresh from what was read.
const schedulesView = createStore({ schedules: null as Schedule[] | null, failed: "", drawn: 0 });

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function describeSchedule(s: Pick<Schedule, "every" | "hours" | "weekday" | "time">): string {
  if (s.every === "hours") return `Every ${s.hours === 1 ? "hour" : `${s.hours} hours`}`;
  return `${s.every === "day" ? "Every day" : s.every === "weekdays" ? "Monday to Friday" : `Every ${WEEKDAYS[s.weekday]}`} at ${s.time}`;
}

async function renderSchedules(): Promise<void> {
  let failed = "";
  const schedules = await bridge.get<Schedule[]>("/schedules").catch((err) => { failed = String(err?.message ?? err); return [] as Schedule[]; });
  schedulesView.set((state) => ({ schedules, failed, drawn: state.drawn + 1 }));
}

const save = (next: ScheduleDraft[], message?: string) => attempt(() => bridge.post("/schedules", { schedules: next }), message).then((ok) => { if (ok) void renderSchedules(); });

export function SchedulesPage() {
  const { schedules, failed, drawn } = useStore(schedulesView, (s) => s);
  useEffect(() => { void renderSchedules(); }, []);

  // Nothing has been read yet: the page is empty until it has, as it always was.
  if (!schedules) return null;
  if (failed) {
    return (
      <>
        <header className="page-head"><h1>Schedules</h1></header>
        <div className="page-body padded"><ListState kind="error" title="The schedules could not be loaded" text={failed} action={{ label: "Try again", icon: "refresh", run: () => void renderSchedules() }} /></div>
      </>
    );
  }
  return (
    <>
      <header className="page-head">
        <h1>Schedules</h1><span className="grow" />
        <button className="primary" onClick={() => openSchedule(null, schedules)}><Icon name="plus" />New schedule</button>
      </header>
      <div className="page-body padded">
        <div className="narrow">
          {schedules.length ? (
            <section>
              <div className="section-head"><div><h2>Recurring tasks</h2><p>Each one starts a task at its time while Switchyard is running. A run is skipped if the previous one is still working.</p></div></div>
              <div className="table-box">{schedules.map((schedule) => <ScheduleRow key={`${drawn}:${schedule.id}`} schedule={schedule} schedules={schedules} />)}</div>
            </section>
          ) : (
            <div className="empty margin-top-48px">
              <h2>No schedules yet</h2>
              <p>Have an agent do something on a rhythm: review the day's changes every evening, check dependencies every Monday, or run a cleanup every few hours.</p>
              <div className="row"><button className="primary" onClick={() => openSchedule(null, schedules)}><Icon name="plus" />New schedule</button></div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function ScheduleRow({ schedule, schedules }: { schedule: Schedule; schedules: Schedule[] }) {
  // Redrawn once a minute, so "5m ago" stays true; the time itself is read when it is drawn.
  useNow(60_000);
  const now = Date.now();
  const lastTask = useApp((s) => (schedule.lastTaskId ? s.tasks.find((t) => t.id === schedule.lastTaskId) : null) ?? null);
  // The switch shows what was just chosen while it is being saved; the row itself follows the next reading.
  const [chosen, setChosen] = useState<boolean | null>(null);
  return (
    <div className={`set-row schedule-row${schedule.enabled ? "" : " is-paused"}`}>
      <Toggle checked={chosen ?? schedule.enabled} onChange={(value) => { setChosen(value); void save(schedules.map((s) => (s.id === schedule.id ? { ...s, enabled: value } : s))); }} label={`Enable ${schedule.name}`} />
      <div className="text">
        <h2 className="truncate">{schedule.name}</h2>
        <p className="truncate">{`${describeSchedule(schedule)} · ${schedule.agent === "auto" ? "routed automatically" : agentName(schedule.agent)} · ${baseName(schedule.cwd)}`}</p>
        <p className="num">
          {schedule.enabled ? `Next run ${formatClock(schedule.nextRunAt)} (in ${formatSpan(schedule.nextRunAt - now)})` : "Paused"}
          {schedule.lastNote ? ` · ${schedule.lastNote}`
            : schedule.lastRunAt ? <>{" · last ran "}{lastTask ? <span className="link" role="button" tabIndex={0} onClick={() => navigate(`task:${lastTask.id}`)} onKeyDown={pressKey(() => navigate(`task:${lastTask.id}`))}>{formatAgo(schedule.lastRunAt, now)}</span> : formatAgo(schedule.lastRunAt, now)}</>
            : null}
        </p>
      </div>
      <button className="small" onClick={() => void attempt(() => bridge.post<{ id?: string }>(`/schedules/${schedule.id}/run`), "Started").then((task) => { if (task?.id) navigate(`task:${task.id}`); })}><Icon name="play" size={14} />Run now</button>
      <button className="small" onClick={() => openSchedule(schedule, schedules)}>Edit</button>
      <IconButton icon="trash" label="Delete this schedule" className="quiet danger" onClick={() => confirmAction("Delete this schedule?", `"${schedule.name}" will no longer run. Tasks it already started stay in the list.`, "Delete", () => save(schedules.filter((s) => s.id !== schedule.id), "Schedule deleted"))} />
    </div>
  );
}

export function openSchedule(existing: Schedule | null, all: Schedule[]): void {
  openDialog((close) => <ScheduleDialog existing={existing} all={all} close={close} />);
}

function ScheduleDialog({ existing, all, close }: { existing: Schedule | null; all: Schedule[]; close: () => void }) {
  // What is being written is kept beside the fields, which hold their own text while it is typed:
  // a number half typed stays as typed.
  const [draft] = useState<ScheduleDraft>(() => (existing ? { ...existing } : { name: "", prompt: "", cwd: saved.get("lastCwd", ""), agent: "auto", kind: "", isolate: false, every: "weekdays", time: "18:00", weekday: 1, hours: 6, enabled: true }));
  const [agents] = useState(() => app.get().agents.filter((a) => a.enabled));
  const kinds = [...new Set(agents.flatMap((a) => [...a.kinds, ...a.never]))].sort();
  const [every, setEvery] = useState(draft.every);
  const [isolate, setIsolate] = useState(draft.isolate);
  const cwd = useRef<HTMLInputElement>(null);
  return (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">{existing ? "Edit schedule" : "New schedule"}</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body">
        <label className="field"><span className="label">Name</span><input defaultValue={draft.name ?? ""} spellCheck={false} autoFocus onChange={(event) => { draft.name = event.target.value; }} placeholder="Evening review" /></label>
        <label className="field"><span className="label">Task</span>
          <textarea rows={5} defaultValue={draft.prompt ?? ""} spellCheck={false} onChange={(event) => { draft.prompt = event.target.value; }} placeholder="What should be done each time? The agent starts fresh on every run, so say everything it needs." /></label>
        <div className="field"><span className="label">When</span>
          <div className="row">
            <select aria-label="How often" className="width-180px" value={every} onChange={(event) => { draft.every = event.target.value as Schedule["every"]; setEvery(draft.every); }}>
              <option value="day">Every day</option><option value="weekdays">Monday to Friday</option><option value="week">Once a week</option><option value="hours">Every few hours</option>
            </select>
            {every === "week" ? <select aria-label="Day" className="width-140px" defaultValue={draft.weekday} onChange={(event) => { draft.weekday = Number(event.target.value); }}>{WEEKDAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}</select> : null}
            {every === "hours"
              ? <><span className="muted">every</span><input key="hours" type="number" min={1} max={168} defaultValue={draft.hours} className="width-80px" aria-label="Hours" onChange={(event) => { draft.hours = Number(event.target.value); }} /><span className="muted">hours</span></>
              : <><span className="muted">at</span><input key="time" type="time" defaultValue={draft.time} className="width-120px" aria-label="Time" onChange={(event) => { draft.time = event.target.value; }} /></>}
          </div>
        </div>
        <div className="field"><span className="label">Folder</span>
          <div className="folder">
            <input ref={cwd} defaultValue={draft.cwd ?? ""} spellCheck={false} onChange={(event) => { draft.cwd = event.target.value; }} placeholder="C:\path\to\project" aria-label="Folder" />
            <button onClick={async () => { const picked = await bridge.pickFolder(cwd.current?.value); if (picked && cwd.current) cwd.current.value = draft.cwd = picked; }}><Icon name="folder" />Browse</button>
          </div>
        </div>
        <div className="dialog-grid">
          <label className="field"><span className="label">Agent</span>
            <select defaultValue={draft.agent} onChange={(event) => { draft.agent = event.target.value; }}>
              <option value="auto">Route automatically</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
            </select></label>
          <label className="field"><span className="label">Kind of work</span>
            <select defaultValue={draft.kind} onChange={(event) => { draft.kind = event.target.value; }}>
              <option value="">Not specified</option>
              {kinds.map((k) => <option key={k} value={k}>{cap(k)}</option>)}
            </select></label>
        </div>
        <label className="check-row"><Toggle checked={isolate} onChange={(value) => { draft.isolate = value; setIsolate(value); }} label="Work in an isolated copy" />
          <span className="text"><b>Work in an isolated copy</b><div className="help">Right for runs that change files: each result waits for you to apply it. Leave off for runs that only report.</div></span></label>
      </div>
      <div className="dialog-foot">
        <span className="grow" /><button onClick={close}>Cancel</button>
        <button className="primary" onClick={async () => {
          const next = existing ? all.map((s) => (s.id === existing.id ? draft : s)) : [...all, draft];
          if (await attempt(() => bridge.post("/schedules", { schedules: next }), existing ? "Schedule saved" : "Schedule added")) {
            close();
            void renderSchedules();
          }
        }}>{existing ? "Save" : "Add schedule"}</button>
      </div>
    </>
  );
}

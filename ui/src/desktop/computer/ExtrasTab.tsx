// What starts agents by itself when something happens, what this computer is and has as agents read
// it, with the user's own notes, and whether voice and Office are there for them.
import { useEffect, useState } from "react";
import { Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, baseName, formatAgo } from "../../lib/format";
import { createStore, useNow, useStore } from "../../lib/store";
import { useName } from "../../lib/voice";
import type { Schedule } from "../../../../src/schedules";
import type { Trigger } from "../../../../src/toolbox/extras/triggers";
import { navigate, setView } from "../navigate";
import { useApp } from "../state";
import { readComputer, useComputer, usePoll } from "./data";
import { Group, Missing } from "./parts";

/** The most the daemon keeps (src/toolbox/extras/machine.ts). */
const MAX_NOTES = 20_000;

interface ProfileAnswer { text: string; notes: string }
// The notes being written survive a look at another page.
const extrasView = createStore({ schedules: null as Schedule[] | null, schedulesFailed: false, profile: null as ProfileAnswer | null, profileFailed: false, looking: false, draft: null as string | null });

async function readSchedules(): Promise<void> {
  const schedules = await bridge.get<Schedule[]>("/schedules").catch(() => null);
  extrasView.set(Array.isArray(schedules) ? { schedules, schedulesFailed: false } : { schedulesFailed: true });
}

async function readProfile(again = false): Promise<void> {
  extrasView.set({ looking: true });
  const path = "/tools/area/extras/profile";
  const answer = again ? await attempt(() => bridge.post<ProfileAnswer>(`${path}/refresh`), "Looked again") : await bridge.get<ProfileAnswer>(path).catch(() => null);
  extrasView.set({ looking: false, ...(typeof answer?.text === "string" ? { profile: { text: answer.text, notes: answer.notes ?? "" }, profileFailed: false } : again ? {} : { profileFailed: true }) });
}

// ---------------- schedules started by an event ----------------

/** What starts it, in words. A webhook's secret is never part of it. */
function describeTrigger(trigger: Trigger): string {
  switch (trigger.type) {
    case "file": return `When a file ${trigger.on === "change" ? "changes" : trigger.on === "any" ? "appears or changes" : "appears"}: ${trigger.path}`;
    case "webhook": return "When its web address is called";
    case "check": return `When this check ${trigger.once ? "starts to fail" : "fails"} (every ${trigger.minutes} min): ${trigger.command}`;
    case "process": return `When ${trigger.name} starts`;
    case "window": return `When a window opens with "${trigger.title}" in its title`;
    default: return "When something happens";
  }
}

function TriggerRow({ schedule }: { schedule: Schedule & { trigger: Trigger } }) {
  useNow(60_000);
  const lastTask = useApp((s) => s.tasks.find((task) => task.id === schedule.lastTaskId)?.id);
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [freeing, setFreeing] = useState(false);
  const change = (fields: Partial<Schedule>, done: string) => attempt(async () => {
    // The whole list is sent back, so it is read again first: one changed meanwhile on the Schedules page stays as it is there.
    const now = await bridge.get<Schedule[]>("/schedules");
    if (!now.some((one) => one.id === schedule.id)) throw new Error("That schedule no longer exists.");
    await bridge.post("/schedules", { schedules: now.map((one) => (one.id === schedule.id ? { ...one, ...fields } : one)) });
  }, done);
  const turn = async (enabled: boolean) => {
    setChosen(enabled);
    await change({ enabled }, enabled ? "Turned on" : "Turned off");
    await readSchedules();
    setChosen(null);
  };
  // What an event brings can be written by others, so its run asks first unless the user lets it act.
  const free = async (actUnasked: boolean) => {
    setFreeing(true);
    await change({ actUnasked }, actUnasked ? "It acts without asking" : "It asks first");
    await readSchedules();
    setFreeing(false);
  };
  return (
    <div className="computer-row">
      <Toggle checked={chosen ?? schedule.enabled} disabled={chosen !== null} onChange={(value) => void turn(value)} label={`Turn on ${schedule.name}`} />
      <div className="text">
        <h2 className="truncate">{schedule.name}</h2>
        <p className="truncate" title={describeTrigger(schedule.trigger)}>{describeTrigger(schedule.trigger)}</p>
        <p>{`${schedule.agent === "auto" ? "Routed automatically" : agentName(schedule.agent)} · ${baseName(schedule.cwd)}${schedule.lastRunAt ? ` · last started ${formatAgo(schedule.lastRunAt)}` : " · not started yet"}`}{schedule.lastNote ? ` · ${schedule.lastNote}` : ""}</p>
        {schedule.trigger.type === "webhook" ? null : <label className="check"><input type="checkbox" checked={schedule.actUnasked === true} disabled={freeing} onChange={(event) => void free(event.target.checked)} /><span>Act without asking<span className="faint"> (off: it asks before it acts)</span></span></label>}
      </div>
      {lastTask ? <div className="actions"><button className="small" onClick={() => navigate(`task:${lastTask}`)}>Last task</button></div> : null}
    </div>
  );
}

// ---------------- the machine profile ----------------

function Notes({ notes }: { notes: string }) {
  const draft = useStore(extrasView, (s) => s.draft);
  const text = draft ?? notes;
  const save = async () => {
    const answer = await attempt(() => bridge.post<{ notes?: string }>("/tools/area/extras/notes", { notes: text }), "Notes saved");
    if (!answer) return;
    // What was typed while it was being saved is still unsaved.
    extrasView.set((state) => ({ draft: state.draft === text ? null : state.draft, profile: state.profile ? { ...state.profile, notes: text } : null }));
    await readProfile();
  };
  return (
    <div className="stack">
      <label className="field"><span className="label">Your notes about this computer</span>
        <textarea rows={6} maxLength={MAX_NOTES} spellCheck={false} value={text} placeholder="Anything an agent should know: which Wi-Fi reaches the server, where the photos are, what never to touch." onChange={(event) => extrasView.set({ draft: event.target.value === notes ? null : event.target.value })} /></label>
      <div className="row"><span className="help grow">Agents read these first. Do not write passwords here.</span>
        <button className="small quiet" disabled={draft === null} onClick={() => extrasView.set({ draft: null })}>Undo</button><button className="small primary" disabled={draft === null} onClick={() => void save()}>Save notes</button></div>
    </div>
  );
}

export function ExtrasTab() {
  const name = useName();
  useNow(60_000);
  const extras = useComputer((s) => s.extras);
  const { schedules, schedulesFailed, profile, profileFailed, looking } = useStore(extrasView, (s) => s);
  const [open, setOpen] = useState(false);
  usePoll(readSchedules, 5000);
  useEffect(() => { void readProfile(); }, []);
  const triggers = (schedules ?? []).filter((schedule): schedule is Schedule & { trigger: Trigger } => Boolean(schedule.trigger));
  const { voice, office } = extras ?? {};
  const refresh = async () => { await readProfile(true); void readComputer(); };
  return (
    <>
      <Group title="Started by events" text="Schedules that wait for something to happen instead of a time." actions={<button className="small" onClick={() => setView("schedules")}>All schedules</button>}>
        {triggers.length ? <div className="table-box">{triggers.map((schedule) => <TriggerRow key={schedule.id} schedule={schedule} />)}</div>
          : schedulesFailed ? <Missing what="Schedules are" /> : <div className="note">{schedules ? "No schedule waits for an event." : "Reading the schedules…"}</div>}
      </Group>
      <Group title="This computer" text={`What agents are told about it${extras?.profile?.at ? `, looked up ${formatAgo(extras.profile.at)}` : ""}.`} actions={profile ? <button className="small" disabled={looking} onClick={() => void refresh()}><Icon name="refresh" size={14} />{looking ? "Looking" : "Look again"}</button> : null}>
        {profile ? (
          <div className="stack">
            <Notes notes={profile.notes} />
            <button className="quiet small disclosure" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name={open ? "chevronDown" : "chevronRight"} size={14} />What agents read</button>
            {open ? <pre className="computer-profile selectable">{profile.text}</pre> : null}
          </div>
        ) : profileFailed ? <Missing what="The machine profile is" /> : <div className="note">Looking at this computer. The first time takes about 15 seconds.</div>}
      </Group>
      {voice || office ? (
        <Group title="Voice and Office">
          <div className="table-box">
            {voice ? <div className="computer-row compact"><div className="text"><h2>Speaking with you</h2><p>{voice.speaking ? "An agent is speaking right now." : voice.problem ? `Windows' own voices are used. ${voice.problem}` : voice.jarvis === "off" ? `Agents can speak. They can listen only while ${name} is on.` : `Agents can speak and listen through ${name}.`}</p></div></div> : null}
            {office ? <div className="computer-row compact"><div className="text"><h2>Office</h2><p>{office.installed === null ? "Looking for it…" : office.installed.length ? `Agents can work in ${office.installed.join(", ")}.` : "Not found on this computer."}</p></div></div> : null}
          </div>
        </Group>
      ) : null}
    </>
  );
}
